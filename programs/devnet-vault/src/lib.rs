use solana_program::{
    account_info::AccountInfo,
    clock::Clock,
    entrypoint,
    entrypoint::ProgramResult,
    instruction::{get_stack_height, TRANSACTION_LEVEL_STACK_HEIGHT},
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    program_pack::Pack,
    pubkey::Pubkey,
    rent::Rent,
    sysvar::Sysvar,
};
#[allow(deprecated)]
use solana_program::{
    system_instruction, system_program,
    sysvar::instructions::{load_current_index_checked, load_instruction_at_checked},
};
use spl_token::state::{Account as TokenAccount, AccountState, Mint};

entrypoint!(process_instruction);

const ATA_PROGRAM: Pubkey = solana_program::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const PORTAL_WBTC: Pubkey = solana_program::pubkey!("3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh");
const DECIMALS: u8 = 8;
const CONFIG_SIZE: usize = 113;
const USER_SIZE: usize = 137;
const RECEIPT_SIZE: usize = 41;
const MAX_SESSION_SLOTS: u64 = 9_000;

#[repr(u32)]
enum Error {
    InsufficientFunds = 1,
    SessionOpen,
    SessionClosed,
    Expired,
    StillActive,
    InvalidEpoch,
    PayoutTooHigh,
    UnderfundedVault,
    MissingDepositFinish,
    BelowMinimumDeposit,
}

fn reject(error: Error) -> ProgramError {
    ProgramError::Custom(error as u32)
}

struct Config {
    operator: Pubkey,
    mint: Pubkey,
    vault: Pubkey,
    house_free: u64,
    accounted: u64,
}

impl Config {
    fn read(program: &Pubkey, account: &AccountInfo) -> Result<Self, ProgramError> {
        let data = account.try_borrow_data()?;
        if account.owner != program || data.len() != CONFIG_SIZE || data[0] != 1 {
            return Err(ProgramError::InvalidAccountData);
        }
        let state = Self {
            operator: key_at(&data, 1),
            mint: key_at(&data, 33),
            vault: key_at(&data, 65),
            house_free: u64_at(&data, 97),
            accounted: u64_at(&data, 105),
        };
        if Pubkey::find_program_address(&state.seeds(), program).0 != *account.key {
            return Err(ProgramError::InvalidSeeds);
        }
        Ok(state)
    }

    fn seeds(&self) -> [&[u8]; 3] {
        [b"vault", self.operator.as_ref(), self.mint.as_ref()]
    }

    fn write(&self, account: &AccountInfo) -> ProgramResult {
        let mut data = account.try_borrow_mut_data()?;
        data[0] = 1;
        data[1..33].copy_from_slice(self.operator.as_ref());
        data[33..65].copy_from_slice(self.mint.as_ref());
        data[65..97].copy_from_slice(self.vault.as_ref());
        write_u64(&mut data, 97, self.house_free);
        write_u64(&mut data, 105, self.accounted);
        Ok(())
    }
}

struct User {
    config: Pubkey,
    owner: Pubkey,
    free: u64,
    locked_stake: u64,
    locked_house: u64,
    epoch: u64,
    expiry: u64,
    digest: [u8; 32],
}

impl User {
    fn read(
        program: &Pubkey,
        account: &AccountInfo,
        config: &Pubkey,
    ) -> Result<Self, ProgramError> {
        let data = account.try_borrow_data()?;
        if account.owner != program || data.len() != USER_SIZE || data[0] != 1 {
            return Err(ProgramError::InvalidAccountData);
        }
        let state = Self {
            config: key_at(&data, 1),
            owner: key_at(&data, 33),
            free: u64_at(&data, 65),
            locked_stake: u64_at(&data, 73),
            locked_house: u64_at(&data, 81),
            epoch: u64_at(&data, 89),
            expiry: u64_at(&data, 97),
            digest: data[105..137].try_into().unwrap(),
        };
        if state.config != *config
            || Pubkey::find_program_address(&state.seeds(), program).0 != *account.key
        {
            return Err(ProgramError::InvalidSeeds);
        }
        Ok(state)
    }

    fn seeds(&self) -> [&[u8]; 3] {
        [b"user", self.config.as_ref(), self.owner.as_ref()]
    }

    fn write(&self, account: &AccountInfo) -> ProgramResult {
        let mut data = account.try_borrow_mut_data()?;
        data[0] = 1;
        data[1..33].copy_from_slice(self.config.as_ref());
        data[33..65].copy_from_slice(self.owner.as_ref());
        write_u64(&mut data, 65, self.free);
        write_u64(&mut data, 73, self.locked_stake);
        write_u64(&mut data, 81, self.locked_house);
        write_u64(&mut data, 89, self.epoch);
        write_u64(&mut data, 97, self.expiry);
        data[105..137].copy_from_slice(&self.digest);
        Ok(())
    }

    fn authorize(&self, signer: &AccountInfo) -> ProgramResult {
        require_signer(signer, &self.owner)
    }
}

fn key_at(data: &[u8], offset: usize) -> Pubkey {
    Pubkey::new_from_array(data[offset..offset + 32].try_into().unwrap())
}

fn u64_at(data: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes(data[offset..offset + 8].try_into().unwrap())
}

fn write_u64(data: &mut [u8], offset: usize, value: u64) {
    data[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
}

fn add(a: u64, b: u64) -> Result<u64, ProgramError> {
    a.checked_add(b).ok_or(ProgramError::ArithmeticOverflow)
}

fn funds(a: u64, b: u64) -> Result<u64, ProgramError> {
    a.checked_sub(b).ok_or(reject(Error::InsufficientFunds))
}

fn require_signer(account: &AccountInfo, key: &Pubkey) -> ProgramResult {
    if !account.is_signer || account.key != key {
        return Err(ProgramError::MissingRequiredSignature);
    }
    Ok(())
}

fn require_writable(accounts: &[&AccountInfo]) -> ProgramResult {
    if accounts.iter().any(|account| !account.is_writable) {
        return Err(ProgramError::InvalidArgument);
    }
    Ok(())
}

fn create_pda<'info>(
    program: &Pubkey,
    payer: &AccountInfo<'info>,
    pda: &AccountInfo<'info>,
    system: &AccountInfo<'info>,
    seeds: [&[u8]; 3],
    size: usize,
) -> ProgramResult {
    create_pda_with_owner(program, payer, pda, system, seeds, size, program)
}

fn create_pda_with_owner<'info>(
    program: &Pubkey,
    payer: &AccountInfo<'info>,
    pda: &AccountInfo<'info>,
    system: &AccountInfo<'info>,
    seeds: [&[u8]; 3],
    size: usize,
    owner: &Pubkey,
) -> ProgramResult {
    if !system_program::check_id(system.key)
        || !system_program::check_id(pda.owner)
        || !pda.data_is_empty()
    {
        return Err(ProgramError::AccountAlreadyInitialized);
    }
    let (address, bump) = Pubkey::find_program_address(&seeds, program);
    if pda.key != &address {
        return Err(ProgramError::InvalidSeeds);
    }
    let seeds = [seeds[0], seeds[1], seeds[2], &[bump]];
    // Fund only the rent shortfall so a prefunded PDA can still be initialized.
    let needed = Rent::get()?
        .minimum_balance(size)
        .saturating_sub(pda.lamports());
    if needed > 0 {
        invoke(
            &system_instruction::transfer(payer.key, pda.key, needed),
            &[payer.clone(), pda.clone(), system.clone()],
        )?;
    }
    invoke_signed(
        &system_instruction::allocate(pda.key, size as u64),
        &[pda.clone(), system.clone()],
        &[&seeds],
    )?;
    invoke_signed(
        &system_instruction::assign(pda.key, owner),
        &[pda.clone(), system.clone()],
        &[&seeds],
    )
}

fn token_account(
    account: &AccountInfo,
    owner: &Pubkey,
    mint: &Pubkey,
) -> Result<TokenAccount, ProgramError> {
    let associated = Pubkey::find_program_address(
        &[owner.as_ref(), spl_token::ID.as_ref(), mint.as_ref()],
        &ATA_PROGRAM,
    )
    .0;
    if account.key != &associated {
        return Err(ProgramError::InvalidAccountData);
    }
    read_token_account(account, owner, mint)
}

fn read_token_account(
    account: &AccountInfo,
    owner: &Pubkey,
    mint: &Pubkey,
) -> Result<TokenAccount, ProgramError> {
    if !spl_token::check_id(account.owner) {
        return Err(ProgramError::InvalidAccountData);
    }
    let data = TokenAccount::unpack(&account.try_borrow_data()?)?;
    if data.owner != *owner
        || data.mint != *mint
        || data.state != AccountState::Initialized
        || data.is_native.is_some()
    {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(data)
}

fn vault_token(config: &Config, config_key: &Pubkey, vault: &AccountInfo) -> ProgramResult {
    let data = token_account(vault, config_key, &config.mint)?;
    if vault.key != &config.vault || data.delegate.is_some() || data.close_authority.is_some() {
        return Err(ProgramError::InvalidAccountData);
    }
    if data.amount < config.accounted {
        return Err(reject(Error::UnderfundedVault));
    }
    Ok(())
}

fn transfer<'info>(
    source: &AccountInfo<'info>,
    destination: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    authority: &AccountInfo<'info>,
    token: &AccountInfo<'info>,
    amount: u64,
    seeds: &[&[&[u8]]],
) -> ProgramResult {
    if amount == 0 || source.key == destination.key || !spl_token::check_id(token.key) {
        return Err(ProgramError::InvalidArgument);
    }
    let instruction = spl_token::instruction::transfer_checked(
        token.key,
        source.key,
        mint.key,
        destination.key,
        authority.key,
        &[],
        amount,
        DECIMALS,
    )?;
    invoke_signed(
        &instruction,
        &[
            source.clone(),
            mint.clone(),
            destination.clone(),
            authority.clone(),
            token.clone(),
        ],
        seeds,
    )
}

fn initialize<'info>(program: &Pubkey, accounts: &[AccountInfo<'info>]) -> ProgramResult {
    let [operator, config_account, mint, vault, system] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(operator, operator.key)?;
    require_writable(&[operator, config_account])?;
    // This program is only for independently minted test assets.
    if !spl_token::check_id(mint.owner) || mint.key == &PORTAL_WBTC {
        return Err(ProgramError::InvalidArgument);
    }
    let mint_data = Mint::unpack(&mint.try_borrow_data()?)?;
    if mint_data.decimals != DECIMALS || mint_data.freeze_authority.is_some() {
        return Err(ProgramError::InvalidAccountData);
    }
    let config = Config {
        operator: *operator.key,
        mint: *mint.key,
        vault: *vault.key,
        house_free: 0,
        accounted: 0,
    };
    vault_token(&config, config_account.key, vault)?;
    create_pda(
        program,
        operator,
        config_account,
        system,
        config.seeds(),
        CONFIG_SIZE,
    )?;
    config.write(config_account)
}

fn move_user_tokens<'info>(
    program: &Pubkey,
    accounts: &[AccountInfo<'info>],
    amount: u64,
    deposit: bool,
) -> ProgramResult {
    let [owner, config_account, user_account, user_ata, vault, mint, token, system] = accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(owner, owner.key)?;
    require_writable(&[config_account, user_account, user_ata, vault])?;
    let mut config = Config::read(program, config_account)?;
    if mint.key != &config.mint || !system_program::check_id(system.key) {
        return Err(ProgramError::InvalidArgument);
    }
    vault_token(&config, config_account.key, vault)?;
    token_account(user_ata, owner.key, mint.key)?;
    let mut user = user_for_move(
        program,
        owner,
        config_account,
        user_account,
        system,
        deposit,
    )?;
    if deposit {
        user.free = add(user.free, amount)?;
        config.accounted = add(config.accounted, amount)?;
        transfer(user_ata, vault, mint, owner, token, amount, &[])?;
    } else {
        user.free = funds(user.free, amount)?;
        config.accounted = funds(config.accounted, amount)?;
        let [a, b, c] = config.seeds();
        let (_, bump) = Pubkey::find_program_address(&[a, b, c], program);
        transfer(
            vault,
            user_ata,
            mint,
            config_account,
            token,
            amount,
            &[&[a, b, c, &[bump]]],
        )?;
    }
    config.write(config_account)?;
    user.write(user_account)
}

fn user_for_move<'info>(
    program: &Pubkey,
    owner: &AccountInfo<'info>,
    config_account: &AccountInfo<'info>,
    user_account: &AccountInfo<'info>,
    system: &AccountInfo<'info>,
    create: bool,
) -> Result<User, ProgramError> {
    if create && system_program::check_id(user_account.owner) && user_account.data_is_empty() {
        let user = User {
            config: *config_account.key,
            owner: *owner.key,
            free: 0,
            locked_stake: 0,
            locked_house: 0,
            epoch: 0,
            expiry: 0,
            digest: [0; 32],
        };
        require_writable(&[owner])?;
        create_pda(
            program,
            owner,
            user_account,
            system,
            user.seeds(),
            USER_SIZE,
        )?;
        Ok(user)
    } else {
        let user = User::read(program, user_account, config_account.key)?;
        user.authorize(owner)?;
        Ok(user)
    }
}

fn swap_deposit<'info>(
    program: &Pubkey,
    accounts: &[AccountInfo<'info>],
    instruction: &[u8],
) -> ProgramResult {
    let [owner, config_account, user_account, stage, vault, mint, token, system, receipt, instructions] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(owner, owner.key)?;
    require_writable(&[owner, config_account, user_account, stage, vault, receipt])?;
    if get_stack_height() != TRANSACTION_LEVEL_STACK_HEIGHT
        || !spl_token::check_id(token.key)
        || !system_program::check_id(system.key)
    {
        return Err(ProgramError::InvalidArgument);
    }
    let current = load_current_index_checked(instructions)?;
    let minimum = u64_at(instruction, 9);
    let deadline = u64_at(instruction, 17);
    let slot = Clock::get()?.slot;
    if minimum == 0 || deadline < slot || deadline - slot > 300 {
        return Err(ProgramError::InvalidArgument);
    }
    let mut config = Config::read(program, config_account)?;
    if mint.key != &config.mint || !spl_token::check_id(mint.owner) {
        return Err(ProgramError::InvalidArgument);
    }
    vault_token(&config, config_account.key, vault)?;

    let nonce = &instruction[1..9];
    let user_seeds = [
        b"user".as_slice(),
        config_account.key.as_ref(),
        owner.key.as_ref(),
    ];
    let receipt_seeds = [b"receipt".as_slice(), user_account.key.as_ref(), nonce];
    let stage_seeds = [
        b"swap-stage".as_slice(),
        receipt.key.as_ref(),
        owner.key.as_ref(),
    ];
    if Pubkey::find_program_address(&user_seeds, program).0 != *user_account.key
        || Pubkey::find_program_address(&receipt_seeds, program).0 != *receipt.key
        || Pubkey::find_program_address(&stage_seeds, program).0 != *stage.key
    {
        return Err(ProgramError::InvalidSeeds);
    }
    if !system_program::check_id(receipt.owner) || !receipt.data_is_empty() {
        return Err(ProgramError::AccountAlreadyInitialized);
    }

    if instruction[0] == 7 {
        // A Begin cannot leave funds or a staging account behind. An identical
        // top-level Finish must follow it in this atomic transaction.
        let mut later = usize::from(current) + 1;
        loop {
            let next = load_instruction_at_checked(later, instructions)
                .map_err(|_| reject(Error::MissingDepositFinish))?;
            if next.program_id == *program
                && next.data.first() == Some(&8)
                && next.data.get(1..) == Some(&instruction[1..])
                && next
                    .accounts
                    .iter()
                    .map(|a| a.pubkey)
                    .eq(accounts.iter().map(|a| *a.key))
            {
                break;
            }
            later += 1;
        }
        create_pda_with_owner(
            program,
            owner,
            stage,
            system,
            stage_seeds,
            TokenAccount::LEN,
            token.key,
        )?;
        return invoke(
            &spl_token::instruction::initialize_account3(
                token.key,
                stage.key,
                mint.key,
                config_account.key,
            )?,
            &[stage.clone(), mint.clone(), token.clone()],
        );
    }

    let staged = read_token_account(stage, config_account.key, mint.key)?;
    if staged.amount < minimum {
        return Err(reject(Error::BelowMinimumDeposit));
    }
    if staged.delegate.is_some() || staged.close_authority.is_some() {
        return Err(ProgramError::InvalidAccountData);
    }
    let mut user = user_for_move(program, owner, config_account, user_account, system, true)?;
    user.free = add(user.free, staged.amount)?;
    config.accounted = add(config.accounted, staged.amount)?;
    let [a, b, c] = config.seeds();
    let (_, bump) = Pubkey::find_program_address(&[a, b, c], program);
    let bump = [bump];
    let signer = &[&[a, b, c, &bump][..]];
    transfer(
        stage,
        vault,
        mint,
        config_account,
        token,
        staged.amount,
        signer,
    )?;
    invoke_signed(
        &spl_token::instruction::close_account(
            token.key,
            stage.key,
            owner.key,
            config_account.key,
            &[],
        )?,
        &[
            stage.clone(),
            owner.clone(),
            config_account.clone(),
            token.clone(),
        ],
        signer,
    )?;
    create_pda(program, owner, receipt, system, receipt_seeds, RECEIPT_SIZE)?;
    let mut data = receipt.try_borrow_mut_data()?;
    data[0] = 1;
    data[1..33].copy_from_slice(owner.key.as_ref());
    write_u64(&mut data, 33, staged.amount);
    config.write(config_account)?;
    user.write(user_account)
}

fn fund_reserve<'info>(
    program: &Pubkey,
    accounts: &[AccountInfo<'info>],
    amount: u64,
) -> ProgramResult {
    let [operator, config_account, source, vault, mint, token] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_writable(&[config_account, source, vault])?;
    let mut config = Config::read(program, config_account)?;
    require_signer(operator, &config.operator)?;
    if mint.key != &config.mint {
        return Err(ProgramError::InvalidArgument);
    }
    vault_token(&config, config_account.key, vault)?;
    token_account(source, operator.key, mint.key)?;
    config.house_free = add(config.house_free, amount)?;
    config.accounted = add(config.accounted, amount)?;
    transfer(source, vault, mint, operator, token, amount, &[])?;
    config.write(config_account)
}

fn allocate(
    config: &mut Config,
    user: &mut User,
    stake: u64,
    reserve: u64,
    expiry: u64,
    slot: u64,
    digest: [u8; 32],
) -> ProgramResult {
    if user.locked_stake != 0 {
        return Err(reject(Error::SessionOpen));
    }
    if stake == 0
        || reserve == 0
        || expiry <= slot
        || expiry.saturating_sub(slot) > MAX_SESSION_SLOTS
        || digest == [0; 32]
    {
        return Err(ProgramError::InvalidArgument);
    }
    let free = funds(user.free, stake)?;
    let house_free = funds(config.house_free, reserve)?;
    let epoch = add(user.epoch, 1)?;
    user.free = free;
    config.house_free = house_free;
    user.locked_stake = stake;
    user.locked_house = reserve;
    user.epoch = epoch;
    user.expiry = expiry;
    user.digest = digest;
    Ok(())
}

fn settle(
    config: &mut Config,
    user: &mut User,
    epoch: u64,
    player_amount: u64,
    slot: u64,
    refund: bool,
) -> ProgramResult {
    if user.epoch != epoch {
        return Err(reject(Error::InvalidEpoch));
    }
    if user.locked_stake == 0 {
        return Err(reject(Error::SessionClosed));
    }
    if refund && slot <= user.expiry {
        return Err(reject(Error::StillActive));
    }
    if !refund && slot > user.expiry {
        return Err(reject(Error::Expired));
    }
    let total = add(user.locked_stake, user.locked_house)?;
    let house = total
        .checked_sub(player_amount)
        .ok_or(reject(Error::PayoutTooHigh))?;
    let free = add(user.free, player_amount)?;
    let house_free = add(config.house_free, house)?;
    user.free = free;
    config.house_free = house_free;
    user.locked_stake = 0;
    user.locked_house = 0;
    user.expiry = 0;
    user.digest = [0; 32];
    Ok(())
}

fn session(program: &Pubkey, accounts: &[AccountInfo], code: u8, data: &[u8]) -> ProgramResult {
    let [signer, config_account, user_account] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_writable(&[config_account, user_account])?;
    let mut config = Config::read(program, config_account)?;
    let mut user = User::read(program, user_account, config_account.key)?;
    let slot = Clock::get()?.slot;
    match code {
        4 => {
            user.authorize(signer)?;
            allocate(
                &mut config,
                &mut user,
                u64_at(data, 0),
                u64_at(data, 8),
                u64_at(data, 16),
                slot,
                data[24..56].try_into().unwrap(),
            )?;
        }
        5 => {
            require_signer(signer, &config.operator)?;
            settle(
                &mut config,
                &mut user,
                u64_at(data, 0),
                u64_at(data, 8),
                slot,
                false,
            )?;
        }
        6 => {
            user.authorize(signer)?;
            let stake = user.locked_stake;
            settle(&mut config, &mut user, u64_at(data, 0), stake, slot, true)?;
        }
        _ => return Err(ProgramError::InvalidInstructionData),
    }
    config.write(config_account)?;
    user.write(user_account)
}

pub fn process_instruction(
    program: &Pubkey,
    accounts: &[AccountInfo],
    instruction: &[u8],
) -> ProgramResult {
    let Some((&code, data)) = instruction.split_first() else {
        return Err(ProgramError::InvalidInstructionData);
    };
    match (code, data.len()) {
        (0, 0) => initialize(program, accounts),
        (1 | 2, 8) => move_user_tokens(program, accounts, u64_at(data, 0), code == 1),
        (3, 8) => fund_reserve(program, accounts, u64_at(data, 0)),
        (4, 56) | (5, 16) | (6, 8) => session(program, accounts, code, data),
        (7 | 8, 24) => swap_deposit(program, accounts, instruction),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn funded() -> (Config, User) {
        (
            Config {
                operator: Pubkey::new_unique(),
                mint: Pubkey::new_unique(),
                vault: Pubkey::new_unique(),
                house_free: 200,
                accounted: 300,
            },
            User {
                config: Pubkey::new_unique(),
                owner: Pubkey::new_unique(),
                free: 100,
                locked_stake: 0,
                locked_house: 0,
                epoch: 0,
                expiry: 0,
                digest: [0; 32],
            },
        )
    }

    #[test]
    fn settlement_conserves_backing_and_limits_operator_to_allocation() {
        let (mut config, mut user) = funded();
        allocate(&mut config, &mut user, 40, 30, 120, 100, [1; 32]).unwrap();
        assert_eq!((user.free, config.house_free), (60, 170));
        assert_eq!(
            settle(&mut config, &mut user, 1, 71, 100, false),
            Err(reject(Error::PayoutTooHigh))
        );
        assert_eq!(
            settle(&mut config, &mut user, 0, 70, 100, false),
            Err(reject(Error::InvalidEpoch))
        );
        settle(&mut config, &mut user, 1, 70, 120, false).unwrap();
        assert_eq!(
            (user.free, config.house_free, config.accounted),
            (130, 170, 300)
        );
        assert_eq!(
            (
                user.locked_stake,
                user.locked_house,
                user.expiry,
                user.digest
            ),
            (0, 0, 0, [0; 32])
        );
        assert_eq!(
            settle(&mut config, &mut user, 1, 70, 120, false),
            Err(reject(Error::SessionClosed))
        );
    }

    #[test]
    fn exhausted_reserve_and_expired_session_keep_funds_recoverable() {
        let (mut config, mut user) = funded();
        assert_eq!(
            allocate(&mut config, &mut user, 40, 201, 120, 100, [1; 32]),
            Err(reject(Error::InsufficientFunds))
        );
        assert_eq!((user.free, config.house_free, user.epoch), (100, 200, 0));
        allocate(&mut config, &mut user, 100, 200, 120, 100, [1; 32]).unwrap();
        assert_eq!(
            allocate(&mut config, &mut user, 1, 1, 120, 100, [2; 32]),
            Err(reject(Error::SessionOpen))
        );
        assert_eq!(
            settle(&mut config, &mut user, 1, 100, 120, true),
            Err(reject(Error::StillActive))
        );
        assert_eq!(
            settle(&mut config, &mut user, 1, 0, 121, false),
            Err(reject(Error::Expired))
        );
        settle(&mut config, &mut user, 1, 100, 121, true).unwrap();
        assert_eq!(
            (user.free, config.house_free, config.accounted),
            (100, 200, 300)
        );
        allocate(&mut config, &mut user, 40, 30, 140, 121, [2; 32]).unwrap();
        assert_eq!(user.epoch, 2);
        assert_eq!(
            settle(&mut config, &mut user, 1, 0, 130, false),
            Err(reject(Error::InvalidEpoch))
        );
    }
}
